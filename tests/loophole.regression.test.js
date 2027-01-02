import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import request from "supertest";
import { io as connect } from "socket.io-client";

process.env.JWT_SECRET ||= "regression_test_secret_0123456789abcdef0123456789";
const { app, server } = await import("../src/app.js");
const { User } = await import("../src/models/user.model.js");
const { Match } = await import("../src/models/match.model.js");
const { MatchRequest } = await import("../src/models/matchRequest.model.js");
const { Conversation } = await import("../src/models/conversation.model.js");
const { Message } = await import("../src/models/message.model.js");
const { Block } = await import("../src/models/block.model.js");
const { Report } = await import("../src/models/report.model.js");
const { default: Call } = await import("../src/models/call.model.js");
const { DeletedMessageEvidence } = await import("../src/models/deletedMessageEvidence.model.js");
const { validatePublicPhotoUrl } = await import("../src/services/imageValidation.service.js");
const { guardSocketHandlers } = await import("../src/utils/guardSocketHandlers.js");

test("socket handler failures are contained and acknowledged", async () => {
    let handler;
    const socket = { on: (_event, fn) => { handler = fn; } };
    guardSocketHandlers(socket);
    socket.on("example", async () => { throw new Error("database down"); });
    let reply;
    await handler({}, (value) => { reply = value; });
    assert.equal(reply.success, false);
    assert.doesNotMatch(JSON.stringify(reply), /database down/);
});

test("production rejects placeholder and unowned photo hosts", () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
        for (const host of ["example.com", "evil.example.com", "engaze-com-backend.onrender.com"]) {
            assert.equal(validatePublicPhotoUrl(`https://${host}/a.jpg`).valid, false, host);
        }
        assert.equal(validatePublicPhotoUrl("https://enagaze-com-backend.onrender.com/a.jpg").valid, true);
    } finally {
        process.env.NODE_ENV = previous;
    }
});

test("safety loopholes stay closed", { skip: !process.env.TEST_MONGO_URI }, async (t) => {
    const dbName = "engaze_loopholes_" + randomUUID().replaceAll("-", "");
    await mongoose.connect(process.env.TEST_MONGO_URI, { dbName });
    await Promise.all([User.init(), DeletedMessageEvidence.init()]);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const clients = [];
    t.after(async () => {
        clients.forEach((client) => client.close());
        await new Promise((resolve) => server.close(resolve));
        if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    });

    const person = (name, extra = {}) => User.create({
        name, username: name, password: "not-a-real-hash", gender: "female", dob: new Date("1996-03-15"),
        bio: "A complete test profile", photos: ["https://images.unsplash.com/a.jpg"], isProfileComplete: true, ...extra,
    });
    const token = (user) => jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: "1h" });
    const api = (user, method, path, body) =>
        request(app)[method]("/api/v1" + path).set("Authorization", "Bearer " + token(user)).send(body);
    const socketFor = (user) => new Promise((resolve, reject) => {
        const client = connect(`http://127.0.0.1:${server.address().port}`, {
            auth: { token: token(user) }, transports: ["websocket"], forceNew: true,
        });
        clients.push(client);
        client.on("connect", () => resolve(client));
        client.on("connect_error", reject);
    });
    const ask = (client, event, data) => client.timeout(5000).emitWithAck(event, data);
    const connectPair = async (a, b) => {
        const match = await Match.create({ users: [a._id, b._id], userPair: Match.getCanonicalPair(a._id, b._id), status: "active" });
        return { match, conversation: await Conversation.create({ match: match._id, participants: [a._id, b._id] }) };
    };

    const [alice, bob, admin] = await Promise.all([person("alice"), person("bobby"), person("adminx", { role: "admin" })]);
    const { conversation } = await connectPair(alice, bob);

    await t.test("banned and suspended accounts cannot be found or contacted", async () => {
        const hour = 3600 * 1000;
        const banned = await person("hidden_banned", { status: "banned" });
        const suspended = await person("hidden_suspended", { status: "suspended", suspensionExpiresAt: new Date(Date.now() + hour) });
        const expired = await person("hidden_expired", { status: "suspended", suspensionExpiresAt: new Date(Date.now() - hour) });
        await Promise.all([banned, suspended, expired].map((user) => connectPair(alice, user)));

        const search = await api(alice, "get", "/users/search?q=hidden_");
        assert.deepEqual(search.body.users.map((u) => u._id), [String(expired._id)]);
        const matches = (await api(alice, "get", "/matches")).body.matches.map((m) => m.matchedUser._id);
        assert.deepEqual(new Set(matches), new Set([String(bob._id), String(expired._id)]));
        for (const user of [banned, suspended]) {
            assert.equal((await api(alice, "get", "/users/profile/public/" + user._id)).status, 404);
            assert.equal((await api(alice, "post", "/matches/requests", { recipientId: user._id })).status, 404);
            assert.equal((await api(alice, "post", "/discovery/swipe", { targetUserId: user._id, toUser: user._id, action: "like" })).status, 404);
        }
        assert.equal((await api(alice, "get", "/users/profile/public/" + expired._id)).status, 200);
    });

    await t.test("a suspension never replaces a ban", async () => {
        const banned = await person("staysbanned", { status: "banned" });
        const direct = await api(admin, "post", `/moderation/users/${banned._id}/suspend`, { durationHours: 1 });
        assert.equal(direct.status, 409);
        const report = await Report.create({ reporter: alice._id, reportedUser: banned._id, category: "other", context: "profile" });
        const viaReport = await api(admin, "patch", `/moderation/reports/${report._id}`, { status: "resolved", action: "suspend" });
        assert.equal(viaReport.status, 409);
        assert.equal((await User.findById(banned._id)).status, "banned");
        assert.equal((await Report.findById(report._id)).status, "pending");
    });

    await t.test("deleted messages are retained for moderators only", async () => {
        const messages = await Message.create(["first threat", "second threat"].map((content) => ({
            conversation: conversation._id, sender: bob._id, content, readBy: [bob._id],
        })));
        const rest = await api(bob, "delete", `/conversations/${conversation._id}/messages/${messages[0]._id}/everyone`);
        assert.equal(rest.status, 200);
        const client = await socketFor(bob);
        const viaSocket = await ask(client, "chat:delete-message", {
            conversationId: String(conversation._id), messageId: String(messages[1]._id), deleteType: "everyone",
        });
        assert.equal(viaSocket.success, true);
        // A repeated delete must not overwrite the original with the notice
        await api(bob, "delete", `/conversations/${conversation._id}/messages/${messages[0]._id}/everyone`);

        const inbox = await api(alice, "get", `/conversations/${conversation._id}/messages`);
        assert.equal(inbox.status, 200);
        const filed = await api(alice, "post", "/safety/report", {
            reportedUserId: bob._id, category: "harassment", context: "chat", conversationId: conversation._id,
        });
        assert.equal(filed.status, 201);
        for (const body of [rest.body, viaSocket, inbox.body, filed.body]) {
            assert.doesNotMatch(JSON.stringify(body), /threat/);
        }

        assert.equal((await api(alice, "get", `/moderation/reports/${filed.body.reportId}`)).status, 403);
        const list = await api(admin, "get", "/moderation/reports");
        assert.doesNotMatch(JSON.stringify(list.body), /threat/);
        const detail = await api(admin, "get", `/moderation/reports/${filed.body.reportId}`);
        assert.deepEqual(detail.body.report.evidence.map((e) => [e.content, e.deletedForEveryone]),
            [["first threat", true], ["second threat", true]]);

        const ttl = (await DeletedMessageEvidence.collection.indexes()).find((index) => index.key.expiresAt);
        assert.equal(ttl.expireAfterSeconds, 0);
    });

    await t.test("a report only captures the conversation with the reported user", async () => {
        const outsider = await person("outsider");
        const filed = await api(alice, "post", "/safety/report", {
            reportedUserId: outsider._id, category: "other", context: "chat", conversationId: conversation._id,
        });
        const stored = await Report.findById(filed.body.reportId).select("+evidence");
        assert.equal(stored.evidence?.length || 0, 0);
    });

    await t.test("a blocked user cannot read presence or last seen", async () => {
        const lastSeenAt = new Date();
        const [viewer, blocker, open] = await Promise.all([
            person("viewer"), person("blocker", { lastSeenAt }), person("openuser", { lastSeenAt }),
        ]);
        await Block.create({ blocker: blocker._id, blocked: viewer._id });
        const client = await socketFor(viewer);
        await socketFor(blocker);
        const hidden = await ask(client, "presence:get", { targetUserId: String(blocker._id) });
        assert.deepEqual([hidden.success, hidden.isOnline, hidden.lastSeenAt], [true, false, null]);
        const visible = await ask(client, "presence:get", { targetUserId: String(open._id) });
        assert.ok(visible.lastSeenAt);

        const hiddenByChoice = await person("privateuser", { lastSeenAt, privacySettings: { lastSeen: "nobody" } });
        await Call.create([blocker, open, hiddenByChoice].map((partner) => ({
            callId: "call_" + randomUUID(), caller: viewer._id, receiver: partner._id,
            participants: [viewer._id, partner._id], callType: "video", status: "completed",
        })));
        const history = await api(viewer, "get", "/calls/history");
        const seen = Object.fromEntries(history.body.calls.map((c) => [c.partner.name, Boolean(c.partner.lastSeenAt)]));
        assert.deepEqual(seen, { blocker: false, openuser: true, privateuser: false });

        // A new connection must not reset the limit
        const second = await socketFor(viewer);
        const burst = await Promise.all(Array.from({ length: 40 }, (_, i) =>
            ask(i % 2 ? client : second, "presence:get", { targetUserId: String(open._id) })));
        assert.ok(burst.filter((r) => r.success).length <= 28);
    });

    await t.test("repeated calls are limited per account", async () => {
        const callee = await socketFor(bob);
        let rings = 0;
        callee.on("call:incoming", () => { rings++; });
        const results = [];
        for (let i = 0; i < 10; i++) {
            const caller = await socketFor(alice);
            const reply = await ask(caller, "call:initiate", { targetUserId: String(bob._id), conversationId: String(conversation._id) });
            results.push(reply);
            if (reply.success) {
                const ended = new Promise((resolve) => callee.once("call:ended", resolve));
                caller.emit("call:end", { callId: reply.callId });
                await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 300))]);
            }
        }
        assert.equal(results.filter((r) => r.success).length, 6);
        assert.equal(results.at(-1).code, "RATE_LIMITED");
        assert.equal(rings, 6);
    });

    await t.test("accepting an old request cannot reopen an ended connection", async () => {
        const [sender, recipient] = await Promise.all([person("sender1"), person("recipient1")]);
        const { match } = await connectPair(sender, recipient);
        const old = await MatchRequest.create({
            sender: sender._id, recipient: recipient._id, status: "accepted",
            userPair: Match.getCanonicalPair(sender._id, recipient._id),
        });
        const accept = () => api(recipient, "post", `/matches/requests/${old._id}/accept`);
        assert.equal((await accept()).status, 200);
        await Match.updateOne({ _id: match._id }, { status: "unmatched" });
        assert.equal((await accept()).body.code, "MATCH_UNMATCHED");
        await Block.create({ blocker: sender._id, blocked: recipient._id });
        const blocked = await accept();
        assert.equal(blocked.body.code, "BLOCKED_USER");
        assert.doesNotMatch(JSON.stringify(blocked.body), /conversationId/);
    });

    await t.test("removing the last photo makes the profile incomplete", async () => {
        const user = await person("photoless");
        assert.equal((await api(user, "delete", "/users/profile/photo/0")).status, 200);
        assert.equal((await User.findById(user._id)).isProfileComplete, false);
        assert.equal((await api(alice, "get", "/users/search?q=photoless")).body.users.length, 0);
    });

    await t.test("search depth is bounded", async () => {
        const deep = await api(alice, "get", "/users/search?q=a&page=1000000");
        assert.deepEqual([deep.status, deep.body.users.length, deep.body.pagination.hasMore], [200, 0, false]);
    });

    await t.test("simultaneous sign-ups with one username report a conflict", async () => {
        const replies = await Promise.all([1, 2, 3].map(() => request(app).post("/api/v1/users/register")
            .send({ name: "Race", username: "same_name", password: "Passw0rd!x" })));
        assert.deepEqual(replies.map((r) => r.status).sort(), [201, 409, 409]);
    });
});
