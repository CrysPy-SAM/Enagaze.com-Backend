import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { User } from "../src/models/user.model.js";
import { Match } from "../src/models/match.model.js";
import { Block } from "../src/models/block.model.js";
import { Swipe } from "../src/models/swipe.model.js";
import { Conversation } from "../src/models/conversation.model.js";
import { Message } from "../src/models/message.model.js";
import { getDiscoveryProfiles } from "../src/controllers/discovery.controller.js";
import { getConversations, getUnreadMessageCount } from "../src/controllers/chat.controller.js";
import { blockUser } from "../src/services/safety.service.js";
import { unreadByConversation } from "../src/services/chatUnread.service.js";

test("MongoDB discovery, inbox visibility, clear boundaries and failure recovery", {
    skip: !process.env.TEST_MONGO_URI,
}, async t => {
    const dbName = "engaze_review_" + randomUUID().replaceAll("-", "");
    await mongoose.connect(process.env.TEST_MONGO_URI, { dbName });
    t.after(async () => {
        if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    });
    const people = Array.from({ length: 9 }, (_, i) => ({
        _id: new mongoose.Types.ObjectId(), name: "Test " + i, status: "active",
        gender: "female", dob: new Date("1996-03-15"), bio: "A complete test profile",
        photos: ["https://example.test/photo.jpg"], isProfileComplete: true,
        email: i + "@example.test", username: "person" + i, normalizedUsername: "person" + i,
    }));
    const [user, other, banned, suspended, expired, blocked, reverse, swiped, eligible] = people;
    banned.status = "banned";
    suspended.status = expired.status = "suspended";
    suspended.suspensionExpiresAt = new Date(Date.now() + 60000);
    expired.suspensionExpiresAt = new Date(0);
    await User.collection.insertMany(people);
    const invoke = async (handler, query = {}) => {
        const res = { status(n) { this.code = n; return this; }, json(body) { this.body = body; } };
        await handler({ user, query }, res);
        return res;
    };
    await Block.collection.insertMany([{ blocker: user._id, blocked: blocked._id },
        { blocker: reverse._id, blocked: user._id }]);
    await Swipe.collection.insertOne({ fromUser: user._id, toUser: swiped._id, action: "pass" });
    const matches = await Match.create([other, banned, suspended, expired].map(person => ({
        users: [user._id, person._id], userPair: Match.getCanonicalPair(user._id, person._id),
    })));
    const feed = await invoke(getDiscoveryProfiles, { pagination: "cursor", limit: 1 });
    assert.equal(feed.code, 200);
    assert.deepEqual(feed.body.profiles.map(p => String(p._id)), [String(eligible._id)]);
    assert.equal(feed.body.hasMore, false);
    const legacy = await invoke(getDiscoveryProfiles, { page: "1", limit: "1" });
    assert.equal(legacy.body.total, 1);
    assert.equal(legacy.body.hasMore, false);
    const insert = t.mock.method(Conversation, "insertMany", async () => {
        throw Object.assign(new Error("Mixed bulk write failure"), {
            code: 11000, writeErrors: [{ code: 11000 }, { code: 121 }],
        });
    });
    assert.equal((await invoke(getConversations)).code, 500);
    insert.mock.restore();
    const inbox = await invoke(getConversations);
    assert.equal(inbox.code, 200);
    assert.deepEqual(new Set(inbox.body.conversations.map(c => String(c.otherParticipant._id))),
        new Set([String(other._id), String(expired._id)]));
    const first = await invoke(getConversations, { limit: "2" });
    const next = await invoke(getConversations, { limit: "2", ...first.body.next, beforeId: String(first.body.next.beforeId) });
    assert.equal(next.body.next, null);
    assert.equal(new Set([...first.body.conversations, ...next.body.conversations].map(c => String(c._id))).size, 2);
    const conv = await Conversation.findOne({ match: matches[0]._id });
    const at = new Date("2025-01-01");
    conv.clearedAt = [{ user: user._id, at }];
    await conv.save();
    const message = { conversation: conv._id, sender: other._id, createdAt: new Date(), content: "hello" };
    await Message.collection.insertMany([message, { ...message, createdAt: at },
        { ...message, deletedFor: [user._id] }, { ...message, readBy: [user._id] },
        { ...message, isDeletedForEveryone: true }]);
    assert.equal((await invoke(getUnreadMessageCount)).body.unreadCount, 1);
    const aggregate = Message.aggregate.bind(Message);
    let queries = 0;
    const stub = t.mock.method(Message, "aggregate", pipeline => {
        queries++;
        return aggregate(pipeline);
    });
    await unreadByConversation(Array.from({ length: 500 }, () => ({ _id: new mongoose.Types.ObjectId() })), user._id);
    assert.equal(queries, 2);
    stub.mock.mockImplementation(async () => { throw new Error("Injected count failure"); });
    assert.equal((await invoke(getUnreadMessageCount)).code, 503);
    stub.mock.restore();
    const save = Match.prototype.save;
    let attempts = 0;
    t.mock.method(Match.prototype, "save", async function (...args) {
        if (++attempts === 1) throw new Error("Transient match failure");
        return save.apply(this, args);
    });
    await blockUser(user._id, other._id);
    assert.equal(attempts, 2);
    assert.equal((await Match.findById(matches[0]._id)).status, "unmatched");
});
