# Engaze system architecture

This is the canonical architecture document. Frontend and workspace copies link here. Operational commands and deployment sequencing live in the [deployment runbook](RENDER_DEPLOYMENT_RUNBOOK.md) and [Docker guide](DOCKER.md). Interview notes and audit reports describe snapshots and can contain historical behavior.

## Runtime topology

Engaze runs a React SPA on the web and packages the React build in Capacitor for Android. Node runs the Express API and Socket.IO gateway in one process, with Mongoose and MongoDB for persistence. A standalone BullMQ worker can consume photo cleanup jobs. Redis is optional for a single API instance, with feature flags for presence, matchmaking, rate limiting, the Socket.IO adapter, and the queue.

```mermaid
flowchart LR
    Client["React browser / Capacitor WebView"]
    Mobile["Android native notification bridge"]
    API["Express and Socket.IO · one API replica"]
    Mongo[("MongoDB")]
    Redis[("Optional Redis")]
    Worker["Optional BullMQ worker"]
    S3[("S3-compatible object storage")]
    FCM["Firebase Cloud Messaging"]
    Peer["Other WebRTC peer"]
    TURN["TURN relay, when configured and selected"]
    Client <-->|JWT REST and signaling| API
    API --> Mongo
    API <--> Redis
    Worker --> Mongo
    Redis <--> Worker
    Client -->|Presigned staging PUT and finalized photo delivery| S3
    API -->|Bounded validation, conditional finalization, proxy and cleanup| S3
    Worker -->|Guarded cleanup| S3
    API --> FCM --> Mobile
    Mobile <-->|Intents and device token| Client
    Client <-->|Direct audio and video| Peer
    Client <-->|Relayed media| TURN <-->|Relayed media| Peer
```

## REST, chat and realtime

- REST routes handle account, profile, discovery, matching, chat history, calls, notifications and safety workflows. MongoDB stores their durable records. The API validates Google identity tokens for Google sign-in and issues the same application JWT used by other clients. Online logout revokes the current bearer and disconnects sockets authenticated with it. Other sessions stay active. Offline sign-out clears local state without a server acknowledgement.
- Chat sends over REST and Socket.IO go through [the shared send service](src/services/chatSend.service.js). It validates participation, eligibility, match and block state, and uses the sender/conversation/clientTempId key for retries. Conditional summary writes prevent older sends from replacing newer previews. A retry can repair a partial write. Transport handlers retain their response formats and dispatch after required persistence. The [unread query service](src/services/chatUnread.service.js) supplies both transports.
- Socket.IO carries authenticated room events, presence, matchmaking and SDP/ICE signaling. Redis can route events across API nodes and store state for selected features. Direct-call ownership, live state, and ringing timers are local to one API process. MongoDB stores call history. Direct calling requires **one API replica** until session state is shared and cross-replica behavior is validated. A restart interrupts local call sessions. Enabling the Redis adapter does not lift this limit.
- Direct call signaling uses the live session and bound participant sockets. A callee may connect to answer a ringing call from an Android notification. Android push delivery and authoritative socket call acceptance have separate lifecycles. The app uses Firebase for push and the native bridge for notification intents and device tokens. Blocking or unmatching closes the live direct call for that participant pair and releases its reservations.
- A direct call rings for up to 35 seconds according to the API deadline. The API sends that deadline with the incoming socket event and limits FCM TTL to the time remaining after token lookup. Native alerts are scoped to a call ID. Native Dismiss silences that device and in-app Decline rejects the call on the server. Modern notification actions check the authenticated ringing state before starting media.

## WebRTC media and photo storage

WebRTC endpoints exchange SDP and ICE over Socket.IO. STUN helps discover candidates. When direct connectivity fails and an appropriate TURN candidate is configured and selected, the media travels through TURN. The Express and Socket.IO process handles signaling and ICE configuration, while media uses the selected peer connection path.

The direct-call UI enters Connected when the peer transport connects. The caller is the sole offerer. The clients order SDP and ICE candidates by negotiation round. Initial setup has a 15-second bound. A temporary disconnect has a three-second grace period, then the caller can issue up to two ICE restart offers per call, with ten seconds per attempt and a twenty-second recovery watchdog. The clients refresh ICE configuration for recovery and stop caching ephemeral TURN credentials ahead of expiry.

The client requests upload authorization, uploads bytes, and confirms the object. The S3-compatible adapter presigns a PUT with an exact content length to a user-scoped key under `profile-photo-uploads/`. The API reads a bounded buffer, validates it, strips metadata where supported, and uses a server-signed conditional PUT to write the exact resulting bytes to a deterministic finalized key. When a PUT outcome is uncertain, confirmation may proceed only after a bounded read verifies equality with those bytes. The client receives a separate delivery URL. Public delivery uses the configured CDN or public base. Private delivery uses an API media URL that rejects staging keys and redirects holders of a delivery URL to a signed GET. This path does not enforce viewer or block state. The development/mock adapter uses an Express binary upload route and can serve bytes directly.

Confirming, replacing or deleting a managed photo records corresponding cleanup intent atomically with the profile change. Cleanup verifies ownership and current references, waits out the upload authorization window and retries through the API sweep or optional BullMQ processor. The worker needs Redis, the same MongoDB database and the same storage namespace as the API. Abandoned staging uploads and objects finalized before a profile commit can fall outside this flow. The public delivery edge must also prevent staging reads independently of the API. [Photo storage setup](docs/PHOTO_STORAGE_SETUP.md)

## Runtime ownership and operations

- The React auth context owns account-scoped state and ignores stale requests from an earlier authentication generation. Individual feature sockets own their respective rooms and media cleanup. Android handles FCM delivery and native notification actions, then the WebView uses authenticated API and Socket.IO operations to join a call.
- MongoDB owns profile, swipe, match, block, conversation, message, call history, notification, device-token and moderation data. Unique indexes and conditional writes protect specific operations. Multi-document relationship changes and call history do not constitute a distributed transaction with the browser, Redis, notification provider or object store.
- Keep process probes, readiness, worker progress and media-provider failures separate in monitoring. Observe MongoDB connectivity and pool utilization, Redis errors and queue lag, pending cleanup age and storage error classes, Socket.IO disconnect causes, TURN failures and FCM delivery failure rates. Exclude bearer tokens, signed URLs and device tokens from telemetry.
- Back up MongoDB before migrations, preserve media retention and reference integrity, and rehearse restore in isolation. The deployment runbook defines release gates and rollback sequencing for the API, worker, frontend and Android client.

## Configuration and startup

- Start the API with `npm start` or the compatibility alias `npm run prod`. Start the optional worker with `npm run worker`. The commands use the checked-in Node entry points.
- The API loads environment configuration before validating JWT settings. `JWT_EXPIRES_IN` defaults to `7d` when absent or blank. Explicit whole-number durations allow `s`, `m`, `h`, `d`, and `w` from `1s` to `30d`. Invalid values fail startup. Process-injected settings take precedence over dotenv.
- The API must connect to MongoDB before opening its listener. Run `npm run migrate:usernames` explicitly for affected legacy data, following the runbook's backup, index verification and rollout order. Startup does not run the migration.
- `/health` and `/livez` are liveness probes. `/readyz` and its API aliases require MongoDB and enabled shared Redis features. Readiness goes down during graceful shutdown. Optional Redis and BullMQ producer degradation is reported while required services can still accept traffic.
- `/api/v1/health/worker` is a separate observation of queue worker connections. Visible workers do not establish job progress. Use readiness for the API container and the Render web service. Monitor worker progress separately.
