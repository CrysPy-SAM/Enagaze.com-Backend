import { test } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { io } from "socket.io-client";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";

test("two API replicas share ringing, busy state, signaling and relationship cleanup", {
    skip: process.env.RUN_REDIS_INTEGRATION_TESTS !== "1", timeout: 25000,
}, async t => {
    const url = process.env.TEST_REDIS_URL || "redis://127.0.0.1:6380";
    assert.equal(new URL(url).hostname, "127.0.0.1", "Use an isolated local test Redis");
    const secret = randomUUID();
    const ids = Array.from({ length: 3 }, () => String(new mongoose.Types.ObjectId()));
    const workers = [], clients = [];
    t.after(async () => {
        for (const client of clients) client.disconnect();
        await Promise.all(workers.map(async worker => {
            const exit = once(worker, "exit");
            worker.postMessage("close");
            const timer = setTimeout(() => worker.terminate(), 2000);
            try { await exit; } finally { clearTimeout(timer); }
        }));
    });
    async function replica() {
        const worker = new Worker(new URL("./helpers/callReplica.js", import.meta.url), {
            workerData: ids.slice(0, 2),
            env: { NODE_ENV: "test", JWT_SECRET: secret, REDIS_ENABLED: "true",
                REDIS_URL: url, SOCKET_IO_REDIS_ADAPTER_KEY: "review-" + ids[0], SOCKET_IO_REDIS_ADAPTER_ENABLED: "true" },
        });
        workers.push(worker);
        return (await once(worker, "message"))[0];
    }
    async function open(port, id) {
        const client = io(`http://127.0.0.1:${port}`, { transports: ["websocket"], reconnection: false,
            auth: { token: jwt.sign({ id }, secret, { expiresIn: "1h" }) } });
        clients.push(client);
        await new Promise((resolve, reject) => client.once("connect", resolve).once("connect_error", reject));
        return client;
    }
    const [first, second] = await Promise.all([replica(), replica()]);
    const a = await open(first, ids[0]);
    const b = await open(second, ids[1]);
    const c = await open(second, ids[2]);
    const send = (client, event, payload) => client.timeout(6500).emitWithAck(event, payload);
    const incoming = once(b, "call:incoming");
    const call = await send(a, "call:initiate", { targetUserId: ids[1] });
    assert.equal(call.success, true, JSON.stringify(call));
    const payload = { callId: call.callId };
    assert.equal((await incoming)[0].callId, call.callId);
    assert.equal((await send(c, "call:initiate", { targetUserId: ids[1] })).code, "USER_BUSY");
    assert.equal((await send(b, "call:accept", payload)).success, true);
    const signal = once(a, "call:signal");
    assert.equal((await send(b, "call:signal", { ...payload, targetUserId: ids[0],
        signal: { type: "answer", sdp: "dummy_sdp" } })).success, true);
    assert.equal((await signal)[0].senderId, ids[1]);
    const ended = once(b, "call:ended");
    workers[1].postMessage("block");
    assert.equal((await ended)[0].callId, call.callId);
    assert.equal((await send(a, "call:end", payload)).code, "CALL_NOT_FOUND");
    const reverse = await send(b, "call:initiate", { targetUserId: ids[0] });
    assert.equal(reverse.success, true);
    assert.equal((await send(a, "call:accept", { callId: reverse.callId })).success, true);
    const disconnected = once(a, "call:ended");
    b.disconnect();
    assert.equal((await disconnected)[0].reason, "partner_disconnected");
});
