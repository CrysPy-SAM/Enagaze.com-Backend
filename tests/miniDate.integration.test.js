import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";
import { io as ioClient } from "socket.io-client";
import { connectToSocket, drainDirectCalls } from "../src/controllers/socketManager.js";
import { getJwtSecret } from "../src/config/jwt.js";
import { User } from "../src/models/user.model.js";
import { Block } from "../src/models/block.model.js";
import { Match } from "../src/models/match.model.js";
import { Conversation } from "../src/models/conversation.model.js";
import { MiniDate } from "../src/models/miniDate.model.js";
import { Notification } from "../src/models/notification.model.js";
import { sendDueMiniDateReminders } from "../src/services/miniDateReminder.service.js";

describe("5-minute dates with MongoDB and real Socket.IO", () => {
    const dbName = `engaze_mini_date_test_${randomUUID()}`;
    let users, match, conversation, app, server, io;
    const clients = [];
    const duration = 1_200;

    const route = () => `/api/v1/conversations/${conversation.id}/mini-date`;
    const rest = (user, method, body) => request(app)[method](route())
        .set("Authorization", `Bearer ${users[user].token}`).send(body);
    const offer = (callType = "audio", delay = 3 * 60_000) => ({
        callType, startsAt: new Date(Date.now() + delay).toISOString(),
    });
    const command = (client, event, data) => client.timeout(3000).emitWithAck(event, data);
    const event = (client, name) => once(client, name, { signal: AbortSignal.timeout(4000) }).then(([data]) => data);
    const connect = async (user) => {
        const client = ioClient(`http://127.0.0.1:${server.address().port}`, {
            auth: { token: users[user].token }, transports: ["websocket"], reconnection: false,
        });
        clients.push(client);
        await event(client, "connect");
        return client;
    };

    before(async () => {
        const uri = process.env.TEST_MONGO_URI?.trim();
        assert.ok(uri, "Set TEST_MONGO_URI to an isolated MongoDB instance.");
        await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 5000 });
        ({ app } = await import("../src/app.js"));
        server = createServer(app);
        io = connectToSocket(server, { miniDateDurationMs: duration });
        app.set("io", io);
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        await Promise.all([User.init(), Match.init(), Conversation.init(), MiniDate.init(), Notification.init()]);
        users = await Promise.all(["alice", "brian", "chris"].map(async (name) => {
            const user = await User.create({
                name, username: `test_${name}`, normalizedUsername: `test_${name}`,
                email: `${name}@example.test`, authProvider: "google", googleId: name,
                usernameSetupCompleted: true, dob: new Date("1996-03-15"), gender: "female",
                bio: "A complete testing profile",
                photos: ["https://example.test/photo.jpg"], isProfileComplete: true,
            });
            return { user, token: jwt.sign({ id: user.id }, getJwtSecret(), { expiresIn: "1h" }) };
        }));
        const userIds = users.slice(0, 2).map(({ user }) => user._id);
        match = await Match.create({ users: userIds, userPair: Match.getCanonicalPair(...userIds) });
        conversation = await Conversation.create({ match: match._id, participants: userIds });
    });

    after(async () => {
        for (const client of clients) client.disconnect();
        if (io) {
            await drainDirectCalls(io);
            await io.close();
        }
        if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    });

    it("allows one invite at a time and gives only the matched recipient authority to accept", async () => {
        assert.equal((await rest(2, "get")).status, 404);
        assert.equal((await rest(0, "post", offer("screen"))).status, 400);
        const proposed = await Promise.all([rest(0, "post", offer()), rest(1, "post", offer())]);
        assert.deepEqual(proposed.map(response => response.status).sort(), [201, 409]);
        const proposer = proposed.findIndex(response => response.status === 201);
        const recipient = 1 - proposer;
        const invite = proposed[proposer].body.date;
        assert.equal(await Notification.countDocuments({
            type: "mini_date_invite", "data.miniDateId": invite.id, recipient: users[recipient].user._id,
        }), 1);
        const accept = { inviteId: invite.id, action: "accept" };
        assert.equal((await rest(proposer, "patch", accept)).status, 409);
        assert.equal((await rest(2, "patch", accept)).status, 404);
        assert.equal((await rest(recipient, "patch", accept)).body.date.status, "accepted");
        const participant = await connect(proposer);
        assert.equal((await command(participant, "mini-date:join", { inviteId: invite.id })).success, false);
        participant.disconnect();
        const create = Notification.create;
        try {
            Notification.create = (notification) => notification.type === "mini_date_reminder" &&
                String(notification.recipient) === users[recipient].user.id
                ? Promise.reject(new Error("Simulated reminder write failure"))
                : create.call(Notification, notification);
            await sendDueMiniDateReminders(io);
            assert.equal((await MiniDate.findOne({ inviteId: invite.id })).remindedAt, null);
            assert.equal(await Notification.countDocuments({ type: "mini_date_reminder", "data.miniDateId": invite.id }), 1);
        } finally {
            Notification.create = create;
        }
        await Promise.all([sendDueMiniDateReminders(io), sendDueMiniDateReminders(io)]);
        assert.equal(await Notification.countDocuments({ type: "mini_date_reminder", "data.miniDateId": invite.id }), 2);
        assert.equal((await rest(proposer, "patch", { ...accept, action: "cancel" })).body.date.status, "cancelled");
        const second = (await rest(recipient, "post", offer("video")).expect(201)).body.date;
        assert.notEqual(second.id, invite.id);
        const alternative = (await rest(proposer, "post", { ...offer(), replaceInviteId: second.id }).expect(201)).body.date;
        assert.notEqual(alternative.id, second.id);
        assert.equal(alternative.invitee, users[recipient].user.id);
        assert.equal((await rest(proposer, "patch", { inviteId: second.id, action: "accept" })).status, 409);
        assert.equal((await rest(recipient, "patch", { inviteId: alternative.id, action: "decline" })).body.date.status, "declined");
    });

    async function joinDate(callType) {
        const { date } = (await rest(0, "post", offer(callType)).expect(201)).body;
        const inviteId = date.id;
        await rest(1, "patch", { inviteId, action: "accept" }).expect(200);
        await MiniDate.updateOne({ inviteId }, { $set: { startsAt: new Date(Date.now() - 1000) } });
        const [first, second, unrelated, outsider] = await Promise.all([connect(0), connect(1), connect(0), connect(2)]);
        const initiation = { miniDateId: inviteId, targetUserId: users[0].user.id, conversationId: conversation.id, callType: "video" };
        assert.equal((await command(outsider, "mini-date:join", { inviteId })).success, false);
        assert.equal((await command(second, "mini-date:join", null)).success, false);
        assert.equal((await command(second, "call:initiate", initiation)).success, false);
        assert.equal((await command(first, "mini-date:join", { inviteId })).waiting, true);
        assert.equal((await command(unrelated, "mini-date:join", { inviteId })).success, false);
        assert.equal((await command(second, "mini-date:join", { inviteId })).waiting, false);
        const incomingCall = event(first, "call:incoming");
        const initiated = await command(second, "call:initiate", initiation);
        assert.equal(initiated.success, true, initiated.message);
        const { callId } = initiated;
        assert.equal((await incomingCall).callType, callType);
        assert.equal((await command(second, "call:initiate", initiation)).callId, callId);
        assert.equal((await command(unrelated, "call:accept", { callId })).success, false);
        assert.equal((await command(first, "call:accept", { callId })).success, true);
        return { first, second, unrelated, outsider, callId };
    }

    it("uses only the joined devices, starts timing at media connectivity, and ends after one vote", async () => {
        const { first, second, unrelated, outsider, callId } = await joinDate("audio");
        assert.equal((await command(unrelated, "mini-date:continue", { callId })).success, false);
        unrelated.disconnect();
        const payload = { callId };
        const clock = event(first, "mini-date:clock");
        first.emit("mini-date:media-ready", payload);
        outsider.emit("mini-date:media-ready", payload);
        assert.equal((await command(first, "mini-date:continue", payload)).success, false);
        second.emit("mini-date:media-ready", payload);
        const timing = await clock;
        assert.ok(timing.endsAt - timing.serverTime <= duration && timing.endsAt > timing.serverTime);
        assert.equal((await command(first, "mini-date:continue", payload)).success, true);
        assert.equal((await command(first, "mini-date:continue", payload)).success, true);
        assert.equal((await event(second, "call:ended")).reason, "mini_date_complete");
        first.disconnect();
        second.disconnect();
        outsider.disconnect();
    });

    it("extends a video date only when both signaling owners vote before the deadline", async () => {
        const { first, second, unrelated, outsider, callId } = await joinDate("video");
        const payload = { callId };
        const clock = event(second, "mini-date:clock");
        first.emit("mini-date:media-ready", payload);
        second.emit("mini-date:media-ready", payload);
        await clock;
        const extended = event(first, "mini-date:extended");
        for (const client of [first, second]) {
            assert.deepEqual(await command(client, "mini-date:continue", payload), { success: true });
        }
        assert.deepEqual(await extended, payload);
        assert.equal((await command(second, "mini-date:continue", payload)).success, false);
        const end = event(second, "call:ended");
        first.emit("call:end", payload);
        assert.equal((await end).callId, callId);
        for (const client of [first, second, unrelated, outsider]) client.disconnect();
    });

    it("rejects a blocked or unmatched conversation", async () => {
        await Match.updateOne({ _id: match._id }, { $set: { status: "unmatched" } });
        assert.equal((await rest(0, "post", offer())).status, 403);
        await Match.updateOne({ _id: match._id }, { $set: { status: "active" } });
        await Block.create({ blocker: users[0].user._id, blocked: users[1].user._id });
        assert.equal((await rest(1, "post", offer())).status, 403);
    });
});
