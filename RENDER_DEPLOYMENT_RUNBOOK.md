# Engaze.com — Render & Vercel Production Deployment Runbook (Phase 5B)

> **Current Status**: Live in Production  
> **Frontend**: Vercel (`https://www.engaze.date` & `https://engaze-com.vercel.app`)  
> **Backend API**: Render Web Service (`https://enagaze-com-backend.onrender.com`)  
> **Database**: MongoDB Atlas Cluster  
> **Storage**: AWS S3 Presigned Media Storage  
> **Distributed Flags**: Disabled in production (`REDIS_ENABLED=false`, `BULLMQ_ENABLED=false`) — Single-Instance In-Memory Resilient Mode  

---

## 1. Target deployment topology

```
                      +-----------------------------------+
                      |   Vercel Edge Network             |
                      |   - https://www.engaze.date       |
                      |   - https://engaze-com.vercel.app |
                      +-----------------+-----------------+
                                        | (HTTPS / WSS)
                                        v
                      +-----------------------------------+
                      |   Render Web Service              |
                      |   - Enagaze.com-Backend-1         |
                      |   - Native Node.js runtime        |
                      |   - Build: npm install            |
                      |   - Start: npm start              |
                      |   - Port: 10000 (Render dynamic)  |
                      +--------+-----------------+--------+
                               |                 |
                   (MongoDB Wire)                (AWS SigV4)
                               v                 v
                      +----------------+   +---------------+
                      | MongoDB Atlas  |   |    AWS S3     |
                      | Shared Cluster |   | Profile Media |
                      +----------------+   +---------------+
```

### Historical live probes from October 26, 2026

These observations predate the final audit. Verify current settings and probes in an isolated deployment before approving a release.
1. **Frontend Root & Custom Domain**:
   - `https://engaze.date` returns `308 Permanent Redirect` to `https://www.engaze.date/` via Vercel edge router (`Server: Vercel`).
   - `https://www.engaze.date/` returns `200 OK` (`Permissions-Policy: camera=(self), microphone=(self)`).
   - `https://engaze-com.vercel.app/` returns `200 OK`.
2. **Backend Live API Health**:
   - `GET https://enagaze-com-backend.onrender.com/api/v1/health` returns:
     ```json
     {
       "status": "healthy",
       "ready": true,
       "database": "connected",
       "uptime": 465,
       "timestamp": "2026-10-26T15:53:47.364Z"
     }
     ```
   - **Verification Note**: `redis` and `bullmq` fields are completely absent from the live payload. This verifies that `REDIS_ENABLED` and `BULLMQ_ENABLED` are safely inactive in production.
3. **Frontend Target Detection**:
   - `frontend/src/environment.js` resolves:
     - At runtime, if hostname is not `localhost` / `127.0.0.1`, it points directly to `https://enagaze-com-backend.onrender.com`.
     - Permitted CORS allowlist in `backend/src/config/cors.js` explicitly includes `https://engaze.date`, `https://www.engaze.date`, and `https://engaze-com.vercel.app`.

---

## 2. Invariants: What Must Stay Unchanged

To prevent any disruption to live users:

### 2.1 Existing Render Web Service
- **Do NOT switch the Render service environment to Docker** without pre-staging. The live service currently runs as a native **Node** environment using `npm install` and `npm start`.
- **Do NOT alter existing build or start commands** on the live Render web service:
  - Build Command: `npm install`
  - Start Command: `npm start`
- **Do NOT change the Render service port handling**: Render injects `PORT` (usually `10000`), which `src/app.js` respects via `process.env.PORT || 8000`.
- **Do NOT change `trust proxy`**: Express is configured with `app.set("trust proxy", 1)` to resolve client IPs accurately behind Render's reverse proxy without IP spoofing.

### 2.2 Existing Vercel Frontend & Custom Domain
- **Do NOT change DNS records** for `engaze.date` or `www.engaze.date`.
- **Do NOT rename or replace** the production backend domain `https://enagaze-com-backend.onrender.com` without updating `frontend/src/environment.js` and re-deploying the frontend.

---

### 2.3 Direct calls across replicas

Keep one API replica when the Socket.IO Redis adapter is disabled. For multiple
replicas, enable REDIS_ENABLED and SOCKET_IO_REDIS_ADAPTER_ENABLED everywhere,
with the same REDIS_URL and SOCKET_IO_REDIS_ADAPTER_KEY for every replica in
one deployment. Give each environment a separate adapter key. Configure the
existing Redis presence, rate limiting and random matchmaking options for
their respective features. Polling transports require load balancer affinity.

Deploy the new API to all replicas before scaling out. One coordinator holds a
15-second Redis lease and renews it every five seconds. It owns the live calls,
busy state, timers and mini-date lobby. Other API replicas forward authenticated
commands via the adapter. If Redis or coordination is unavailable, call setup
can fail. A coordinator restart interrupts live calls and a replacement may
need to wait for the lease to expire. There is no live call recovery after a
coordinator crash. Drain calls before rolling the coordinator.

For deployments with automatic index creation disabled, add these two
indexes in the target application database through the normal migration
process. These are separate from the Phase 2D.1 migration.

```js
db.conversations.createIndex({ participants: 1, lastMessageAt: -1, _id: -1 })
db.blocks.createIndex({ blocked: 1, blocker: 1 })
```

Against an isolated local Redis instance, set
RUN_REDIS_INTEGRATION_TESTS=1 and TEST_REDIS_URL and run
`node --test tests/direct.cluster.test.js` from backend. This covers two
Socket.IO servers using real Redis and fixture user, match and history data.
Also smoke-test production-like proxy affinity and WebRTC media on staging.

For direct-call updates, deploy the compatible API before distributing the Android build. Keep existing authenticated call commands available during mixed-version rollout. Modern notifications use the server deadline and an authenticated ringing check. Legacy timestamp-only pushes take the older acceptance path with a local time bound. Let outstanding ringing notifications age out before intentionally rolling the API back. See [the architecture document](CORE_SYSTEM_ARCHITECTURE.md) for the ICE recovery and deadline policies.

### 2.4 Explicit legacy username migration

Before deploying to a database with unmigrated users, take the usual database
backup, verify the unique sparse `normalizedUsername` index, and run
`npm run migrate:usernames` once from the backend with the target Mongo URI.
Use one operator-run job per target. Review its exit status and unresolved
collision warnings before proceeding with the API rollout. The command uses
bounded pages and can be rerun after interruption. Conditional writes preserve
concurrent edits and leave already migrated records alone. The API no longer
runs the backfill on startup. Legacy exact-username login and schema defaults
remain available during rollout.

## 3. Environment Variables Reference

### 3.1 Live API Web Service (Current Production)

| Variable Name | Required | Purpose / Constraints |
|---|:---:|---|
| `NODE_ENV` | Yes | Set to `production`. |
| `PORT` | Auto | Injected automatically by Render (do not override). |
| `MONGO_URI` | Yes | MongoDB Atlas connection string (`mongodb+srv://...`). |
| `JWT_SECRET` | Yes | Minimum 32-character high-entropy secret. Fails closed on startup if missing. |
| `JWT_EXPIRES_IN` | No | Defaults to `7d` when unset or blank. Whole-number durations from `1s` to `30d` use `s`, `m`, `h`, `d`, or `w`. Invalid values fail startup. |
| `CLIENT_URL` | Yes | Primary frontend URL: `https://www.engaze.date`. |
| `ALLOWED_ORIGINS` | Optional | Additional origins (e.g. `https://engaze-com.vercel.app,https://engaze.date`). |
| `STORAGE_PROVIDER` | Yes | `s3` for AWS S3 photo storage. |
| `AWS_ACCESS_KEY_ID` | Yes | IAM credentials for S3 operations. |
| `AWS_SECRET_ACCESS_KEY` | Yes | IAM secret for S3 operations. |
| `AWS_REGION` | Yes | S3 bucket AWS region (e.g. `ap-southeast-2`). |
| `AWS_S3_BUCKET` | Yes | Target S3 bucket name. |
| `REDIS_ENABLED` | **No** | Default `false` in production. Keep unset/false until Redis is provisioned. |
| `BULLMQ_ENABLED` | **No** | Default `false` in production. Keep unset/false. |

### 3.2 Optional Background Worker Service (Future Infrastructure)

If a separate Render Background Worker is provisioned in the future, it requires:

| Variable Name | Required | Purpose / Constraints |
|---|:---:|---|
| `NODE_ENV` | Yes | Set to `production`. |
| `REDIS_ENABLED` | Yes | Set to `true` (worker cannot run without Redis). |
| `REDIS_URL` | Yes | Internal Render Valkey/Redis URL (e.g. `redis://red-xxxx:6379`). |
| `BULLMQ_ENABLED` | Yes | Set to `true`. |
| `BULLMQ_KEY_PREFIX` | Optional | Namespace prefix, default `engaze:bullmq`. |
| `BULLMQ_CONCURRENCY`| Optional | Bounded job concurrency (default `5`, max `50`). |
| `AWS_*` credentials | Yes | Required to execute S3 deletion in `mediaCleanup.worker.js`. |

---

Photo cleanup workers require `MONGO_URI` for the same database as the API.
The worker checks the persisted intent and live photo references before any S3 delete.
The API also retries due intents when BullMQ is disabled or unavailable. Stop older
cleanup workers before enabling this implementation, since older processors bypass
the live reference check. Existing jobs without a durable intent are skipped.

### Photo storage release gate

Before updating the API, authorize both `profile-photo-uploads/` and
`profile-photos/` for the storage role. Give the cleanup worker delete access
to those same managed prefixes. Deny anonymous staging reads at the delivery
edge and scope abandoned-upload expiry to `profile-photo-uploads/`.

In an isolated bucket, verify that signed staging PUTs cannot write finalized
keys, that the provider atomically enforces `If-None-Match: *` on the server's
finalized PUT, and that a conditional conflict leaves the first committed bytes
intact. Verify that the provider rejects PUTs whose body length differs from the
signed length using a disposable bucket and the shipped browser and WebView.
The API requires staging reads and finalized conditional writes and
reads. The cleanup identity also needs delete permissions in the managed scope.

Verify that the delivery edge cannot read staging keys, including when the
application uses a public CDN or direct bucket delivery. Pending qualification,
keep upload and delivery rollout gated. If using private delivery, verify the
bucket disallows anonymous reads and the API rejects staging media requests.
Qualify a narrow retention or reconciliation procedure for abandoned uploads and
unreferenced finalizations before enabling broad uploads. Do not expire the
whole `profile-photos/` prefix. It contains published and legacy assets.

## 4. Architectural Evaluation: Do We Need a Worker & Redis Right Now?

### 4.1 Photo cleanup with or without BullMQ

Photo mutations write their cleanup intents to MongoDB. Objects become eligible
after the upload authorization window closes. The API sweep retries due intents
with or without BullMQ. Enqueueing through BullMQ provides a second processing
path. Both paths verify ownership and live references before storage deletion.

### 4.2 Render Cost & Plan Considerations
- **Render Web Services**: Have a Free tier option (512MB RAM, spins down after 15m inactivity).
- **Render Background Workers**: **NO FREE TIER**. Render requires a minimum **Starter** plan ($7/month) to run a background worker.
- **Render Key-Value (Redis/Valkey)**:
  - Render Free Redis: Ephemeral, 25MB RAM, and automatically deleted after 30 days. Unsuitable for production.
  - Render Paid Valkey/Redis: Starts at $7/month (Starter tier, 256MB).
- **Total Added Cost**: Provisioning a separate Background Worker + persistent Redis on Render adds at least **$14/month**.

### 4.3 Recommendation: Safest Next Step
**Do NOT provision a Render Background Worker or enable BullMQ in production at this time.**

The single-instance API can service the current photo cleanup path through its periodic sweep.

Only introduce Redis and Background Workers when:
1. Horizontal scaling across 2+ Web Service instances is required (necessitating distributed presence and Socket.IO adapter).
2. Asynchronous job throughput exceeds API sweep capacity (e.g., video processing or batch email generation).

---

## 5. Controlled Future Rollout Sequence (If Scaling to Redis & Worker)

If and when distributed coordination is required, execute in this exact sequence:

```mermaid
flowchart TD
    Step1["Step 1: Provision Render Key-Value (Valkey/Redis)<br/>Private Network Only"]
    Step2["Step 2: Add REDIS_URL to Web Service<br/>Test REDIS_ENABLED=true (Keep other flags false)"]
    Step3["Step 3: Enable Rate Limiting on Redis<br/>RATE_LIMIT_REDIS_ENABLED=true"]
    Step4["Step 4: Provision Background Worker Service<br/>Start Command: npm run worker"]
    Step5["Step 5: Enable BULLMQ_ENABLED=true on API & Worker"]

    Step1 --> Step2
    Step2 --> Step3
    Step3 --> Step4
    Step4 --> Step5
```

### Step 1: Provision Render Key-Value (Valkey/Redis)
1. In Render Dashboard $\rightarrow$ **New +** $\rightarrow$ **Key-Value (Redis/Valkey)**.
2. Select the same region as the Web Service (e.g., Oregon).
3. Choose the Starter plan ($7/mo) with persistent storage.
4. Note the **Internal Connection String** (e.g., `redis://red-xxxx:6379`). **Never use the external connection string for backend services.**

### Step 2: Validate Private Network Connectivity
From the Render Web Service Shell (or via `/api/v1/health` probe):
1. Add `REDIS_URL` pointing to the internal Redis URL.
2. Set `REDIS_ENABLED=true`. Keep all other flags (`BULLMQ_ENABLED`, `SOCKET_IO_REDIS_ADAPTER_ENABLED`, etc.) `false`.
3. Verify that `/api/v1/health` reports `"redis": "connected"` and status `200 OK`.

### Step 3: Provision the Render Background Worker
1. In Render Dashboard $\rightarrow$ **New +** $\rightarrow$ **Background Worker**.
2. Connect repository `Enagaze.com-Backend`.
3. Set:
   - **Environment**: `Node`
   - **Build Command**: `npm install`
   - **Start Command**: `npm run worker`
   - **Instance Type**: Starter ($7/mo)
4. Configure Worker Environment Variables:
   - `NODE_ENV=production`
   - `REDIS_ENABLED=true`
   - `REDIS_URL=<internal-valkey-url>`
   - `BULLMQ_ENABLED=true`
   - `AWS_*` S3 credentials
5. **Health Checks on Background Workers**:
   - Render Background Workers do **not** have public ports and do **not** support HTTP health check paths.
   - Do **NOT** configure a health check path for the background worker service. Render monitors the worker process directly via PID and exit status.

### Step 4: Enable BullMQ on the API Web Service
1. On the Web Service, add `BULLMQ_ENABLED=true`.
2. Check `/api/v1/health` for the producer status and
   `/api/v1/health/worker` for the queue's registered worker count.
   Verify worker logs and successful cleanup jobs for evidence of progress.

---

## 6. Smoke Tests & Verification Checklist

Execute these smoke tests after any production configuration change:

### 6.1 Website & Routing Smoke Test
- [ ] Open `https://www.engaze.date` in an incognito window.
- [ ] Confirm landing page loads with zero console errors.
- [ ] Confirm WebRTC device permissions prompt (camera/mic) functions as expected.

### 6.2 Health & Readiness Probes
```bash
# Liveness probe: confirms HTTP listener is responsive
curl -i https://enagaze-com-backend.onrender.com/health

# Expected: HTTP 200 OK, {"status":"ok","service":"Engaze.com Backend API",...}

# Readiness probe: confirms database and active services
curl -i https://enagaze-com-backend.onrender.com/api/v1/health

# Expected: HTTP 200 OK, {"status":"healthy","ready":true,"database":"connected",...}
```

Configure Render's web service health check to use `/readyz`. The aliases
`/api/v1/health`, `/api/v1/health/ready` and `/api/v1/health/readyz` report
the same readiness. `/health` and `/livez` are process probes.

Readiness requires MongoDB and any configured shared Redis features (Socket.IO
adapter, Redis presence, matchmaking and distributed rate limiting). Core
Redis with no shared consumer and BullMQ are optional and exposed as separate
status fields. If the worker probe cannot inspect Redis client registrations,
it reports `unknown`. Keep the worker probe out of API readiness.

### 6.3 Authentication Smoke Test
- [ ] Log in with an existing user account or register a test account on `https://www.engaze.date`.
- [ ] Confirm JWT token is returned and stored in localStorage.
- [ ] Confirm profile page loads user data from `GET /api/v1/users/profile`.

### 6.4 Profile Photo Upload & Cleanup Smoke Test
- [ ] Upload a new profile photo (valid JPEG/PNG/WebP, <5MB).
- [ ] Verify image preview displays and saves.
- [ ] Upload a replacement photo.
- [ ] Verify that:
  - When BullMQ is disabled: the API sweep removes the retired object after the upload authorization window.
  - When BullMQ is enabled: Check worker logs in Render Dashboard to see:
    `[BullMQ:Worker] Job media-cleanup-... (cleanup-object) completed successfully.`

---

## 7. Rollback Procedures

### 7.1 Rollback of optional Redis features
If Redis-dependent features can be disabled for the deployment, change the configuration with a planned API restart:
1. In Render Dashboard $\rightarrow$ Web Service $\rightarrow$ **Environment**:
   - Set `BULLMQ_ENABLED=false`
   - Set `REDIS_ENABLED=false`
2. Save changes. Render restarts the Node.js process gracefully.
3. The API resumes processing durable photo cleanup intents after restart.

### 7.2 Service Rollback via Render Deploy History
1. In Render Dashboard $\rightarrow$ Web Service $\rightarrow$ **Events**.
2. Locate the previous successful deploy.
3. Click **Rollback to this deploy**.

If rolling back from staged photo uploads, first stop issuance and confirmation
at the ingress and drain outstanding upload capabilities for their full
configured lifetime. Keep the guarded cleanup path and existing finalized URLs
working. Prevent previously issued staging authorizations from reaching an older
confirmation implementation. Prefer a forward patch if the rollback cannot
preserve these guarantees. Never roll back by deleting stored objects or
restoring MongoDB over current user writes.

---

## 8. Dashboard Information Checklist (For Operator Inspection)

Since dashboard settings cannot be programmatically verified without credentials, check these settings manually in your dashboards:

### Render Dashboard Checklist:
- [ ] **Instance Plan**: Check whether `Enagaze.com-Backend-1` is on the **Free** tier or a paid plan (Starter/Standard).
- [ ] **Node.js Version**: Confirm the active Node version in Render build settings or via `NODE_VERSION` environment variable.
- [ ] **Health Check Path**: Confirm whether Health Check Path is set in Render service settings (use `/readyz` or its equivalent `/api/v1/health`).
- [ ] **Auto-Deploy**: Check whether **Auto-Deploy** is enabled for pushes to the `main` branch.

### Vercel Dashboard Checklist:
- [ ] **Environment Variables**: Confirm whether `REACT_APP_API_URL` is set in Vercel project settings or if it relies on `environment.js` fallback (`https://enagaze-com-backend.onrender.com`).
- [ ] **Domains**: Confirm `engaze.date` and `www.engaze.date` both show green checkmarks (Valid Configuration) in Vercel $\rightarrow$ Settings $\rightarrow$ Domains.

