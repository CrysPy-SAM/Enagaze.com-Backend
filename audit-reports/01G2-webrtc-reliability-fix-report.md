# Part 1G.2 — Direct-call WebRTC reliability

Scope: G-05 from [the distributed calling audit](01G-distributed-calling-audit.md), using [Part 1G.1](01G1-call-lifecycle-fix-report.md) as the lifecycle baseline. The starting backend revision was `acd69ad` and the starting frontend revision was `c45a7cd`. Both working trees were clean.

## Verified root causes

| Surface | Before | After |
| --- | --- | --- |
| Direct peer state | `DirectCallContext.jsx` marked a call Connected when it exchanged SDP, even with ICE and DTLS still negotiating. ICE failure only produced a console warning. | The provider requires a negotiated, stable SDP round and `RTCPeerConnection.connectionState === "connected"`, with ICE neither disconnected nor failed. The modal shows recovery status during an interruption. |
| Signaling order | The unversioned, call-wide candidate queue accepted candidates without knowing which SDP they belonged to. The server does asynchronous authorization and forwards the opaque signal, so arrival order alone is insufficient. | The caller alone offers. SDP and candidates carry a bounded negotiation round and candidates wait for the corresponding remote description. Username fragments are checked when present. Duplicates, conflicting offers and old-round signaling are ignored. |
| TURN caching | The shared auth getter cached all ICE responses for five minutes while TURN credentials are independently configured to expire on the server. Direct calls also hardcoded the transport policy to `all`. | The authenticated route advertises expiry and server time and returns `Cache-Control: no-store`. The provider cache is scoped to the current bearer, capped by the shortest advertised credential validity, and understands legacy timestamped usernames. Direct calls honor the selected transport policy. |
| Terminal cleanup | Part 1G.1 already stopped tracks and closed the peer on active-call reset and correlated terminal events by call ID. A failed media negotiation had no path to invoke it. | Negotiation failure emits the authorized `call:end` command and invokes the existing reset. Closing a call cancels timers and invalidates delayed SDP, candidate and credential-refresh work. |

`backend/src/controllers/socketManager.js` continues to enforce participant authorization and signaling socket ownership before forwarding. `frontend/src/pages/randomVideo.jsx` has its own negotiation and restart logic and consumes the shared ICE getter. Its event protocol and Android notification acceptance routing remain as before.

## Recovery policy

- Initial connectivity has a 15-second deadline from peer creation. Transport disconnection allows a three-second grace period for natural recovery. An ICE or transport failure observed without an active grace period starts recovery immediately.
- The caller issues at most two ICE restart offers over the lifetime of the call. The callee can request recovery and answers restart offers. Each attempt has a ten-second deadline and each recovery episode has a twenty-second watchdog. If an offer remains unanswered, the caller rolls it back before issuing the next round. A later valid offer can supersede a missing earlier one.
- ICE configuration is refreshed before a restart with a four-second HTTP timeout. If refresh fails, the browser keeps its current configuration for that attempt. The cache stops returning ephemeral credentials one second ahead of their calculated expiration. With the updated API, remaining validity is applied from the local request start to account for network latency and client/server clock offset. Legacy payloads use the client clock to interpret the embedded timestamp.
- Each pending round retains at most 64 remote candidates. Initial candidates that arrive before the peer is created use a separate 64-candidate buffer. Call ID correlation and the existing lifecycle generation prevent delayed work from mutating a newer call.
- The retry windows and candidate caps are conservative implementation choices. They are covered by mocked timers and have not been measured against live client or TURN traffic.

## Exact changes and Git diff

| Path | Change |
| --- | --- |
| `frontend/src/contexts/DirectCallContext.jsx` | Wires negotiation to the active call, peer, authorized signal channel and existing media reset. Guards duplicate accepted events. |
| `frontend/src/utils/directCallNegotiation.js` | Owns signaling serialization, candidate ordering, recovery deadlines and disposal. |
| `frontend/src/components/DirectVideoCallModal.jsx` | Shows actual setup and reconnecting status while the peer is connecting. |
| `frontend/src/contexts/AuthContext.jsx` | Implements authenticated, expiry-aware ICE config caching and bounded direct-call refresh requests. |
| `frontend/src/utils/iceConfigCache.js` | Calculates a conservative client cache expiry from both new and legacy credentials. |
| `frontend/src/utils/directCallNegotiation.test.js` | Mocks peer state, SDP races, credentials, timed attempts and cancellation. |
| `frontend/src/components/directVideoCall.test.js` | Verifies timed failure closes the peer and stops camera and microphone tracks, alongside the existing Android acceptance and call-restart tests. |
| `backend/src/config/webrtc.js` | Adds expiry metadata for the generated TURN username. |
| `backend/src/controllers/webrtc.controller.js` | Makes authenticated ICE responses non-cacheable over HTTP and includes credential expiry and server time. |
| `backend/tests/webrtc.turn.test.js` | Asserts ephemeral/static expiry behavior and the HTTP cache contract. |

Frontend: four tracked paths modified and three new paths. Backend: three tracked paths modified. This report sits in the workspace audit directory, outside the frontend and backend Git roots.

## Validation

| Check | Result |
| --- | --- |
| Backend available regression suites | 718 passed across 215 suites. An earlier parallel run had one 20-second JWT subprocess timeout. The full rerun with test concurrency capped at four passed. |
| Frontend regression suites | 182 passed across 21 suites. The focused negotiation and direct-call provider run passed 21 tests across two suites. |
| Frontend production build | Compiled successfully and generated an index.html in a temporary build directory. Browserslist emitted a stale-data notice. |
| Git whitespace checks | Passed in both repositories. |

Commands used from the respective repository roots:

```powershell
# Backend, isolated loopback URI and mocked storage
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
$suites=Get-ChildItem tests -Filter '*.test.js' | Where-Object Name -NotIn @(
    'username.management.test.js', 'bullmq.real.redis.integration.test.js'
)
node --test --test-concurrency=4 @($suites.FullName)

# Frontend
$env:CI='true'
node node_modules/react-scripts/bin/react-scripts.js test --watch=false --runInBand
$env:BUILD_PATH=Join-Path $env:TEMP ('engaze-part1g2-build-' + [guid]::NewGuid().ToString('N'))
npm.cmd run build
Test-Path (Join-Path $env:BUILD_PATH 'index.html')

# Both repositories
git -c core.safecrlf=false diff --check
```

Frontend WebRTC coverage uses mocked peer connections, camera and microphone tracks, socket handlers and timers. Backend TURN tests validate credential generation and the authenticated HTTP contract, without allocating a relay. The real MongoDB username suite and opt-in real Redis/BullMQ suite were excluded. Docker was installed but its daemon pipe was unavailable, and no local MongoDB or Redis server executable was available.

## Remaining limitations

- Live browser-to-browser ICE switching, TURN-only connectivity, TURN allocation renewal, and physical Android WebView background/foreground recovery require isolated device and relay testing. Existing Android notification acceptance was exercised with mocks.
- Mixed client versions can negotiate the initial call using the legacy signal shape. Recovery across a mixed pair may terminate on the bounded deadline if the legacy peer omits the restart round or does not act on a restart request.
- An expired TURN credential can cause allocation or refresh failure in the browser. The application refreshes before a restart and prevents stale cache reuse. The live relay still governs allocation lifetime.
- The existing single API replica and process-local call lifecycle still apply.

## Safe rollback

Review the two repository diffs first so any subsequent edits can be preserved. Restore only the four modified frontend paths from `c45a7cd` and the three modified backend paths from `acd69ad`, or reverse only the Part 1G.2 hunks if any path has newer edits. Remove the three new frontend utility/test paths listed above and this report only if they still contain just Part 1G.2 work. The starting revisions already include Parts 1A–1G.1. The changes require no data migration or configuration rollback.

## Technical references

- SDP and collision handling. [MDN perfect negotiation](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Perfect_negotiation)
- Restart semantics and peer transport state. [MDN restartIce](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/restartIce) · [MDN connectionState](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/connectionState)
- Remote ICE candidate requirements and JSEP behavior. [MDN addIceCandidate](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/addIceCandidate) · [W3C WebRTC specification](https://www.w3.org/TR/webrtc/)
- TURN relay role and credential configuration. [WebRTC TURN server guide](https://webrtc.org/getting-started/turn-server)
