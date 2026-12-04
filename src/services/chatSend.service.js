import { Block } from "../models/block.model.js";
import { Conversation } from "../models/conversation.model.js";
import { Match } from "../models/match.model.js";
import { Message } from "../models/message.model.js";
import { toMessageDto } from "../serializers/profile.serializer.js";
import { safeLean } from "../utils/queryHelper.js";
import { checkUserEligibility } from "./eligibility.service.js";

async function advanceConversation(conversationId, message) {
    const { _id, createdAt } = message;
    // Match the same (createdAt, _id) order used by message history.
    const result = await Conversation.updateOne({
        _id: conversationId,
        $or: [
            { lastMessage: null },
            { lastMessageAt: null },
            { lastMessageAt: { $lt: createdAt } },
            { lastMessageAt: createdAt, lastMessage: { $lt: _id } },
        ],
    }, [{
        $set: {
            lastMessage: _id,
            lastMessageAt: createdAt,
            // A delayed projection must preserve hides set at or after the message.
            hiddenFor: {
                $filter: {
                    input: { $ifNull: ["$hiddenFor", []] },
                    as: "hiddenUser",
                    cond: {
                        $in: ["$$hiddenUser", {
                            $map: {
                                input: {
                                    $filter: {
                                        input: { $ifNull: ["$clearedAt", []] },
                                        as: "clear",
                                        cond: { $gte: ["$$clear.at", createdAt] },
                                    },
                                },
                                as: "recentClear",
                                in: "$$recentClear.user",
                            },
                        }],
                    },
                },
            },
        },
    }]);
    if (!result.matchedCount && !(await Conversation.findById(conversationId))) {
        throw new Error("Conversation disappeared during send");
    }
    return result.modifiedCount > 0;
}

export async function sendChatMessage({ conversationId, sender, content, clientTempId, mayWrite = () => true }) {
    const conversation = await Conversation.findById(conversationId);
    if (!conversation) return { error: "NOT_FOUND" };

    const senderId = sender._id;
    const participants = conversation.participants.map((participant) => participant?._id || participant);
    if (!participants.some((participant) => String(participant) === String(senderId))) {
        return { error: "NOT_PARTICIPANT" };
    }

    const eligibility = checkUserEligibility(sender);
    if (!eligibility.isEligible) return { error: "INELIGIBLE", eligibility };

    const recipientId = participants.find((participant) => String(participant) !== String(senderId));
    const [blocked, match] = await Promise.all([
        recipientId ? Block.isBlockedBidirectional(senderId, recipientId) : false,
        conversation.match ? safeLean(Match.findById(conversation.match).select("status")) : null,
    ]);
    if (blocked) return { error: "BLOCKED_USER" };
    if (match?.status === "unmatched") return { error: "MATCH_UNMATCHED" };
    if (match && match.status !== "active") return { error: "MATCH_NOT_ACTIVE" };

    const key = { conversation: conversationId, sender: senderId, clientTempId };
    const findExisting = () => Message.findOne(key).populate({ path: "sender", select: "name photos" });
    let message = clientTempId ? await findExisting() : null;
    if (!mayWrite()) return { error: "SESSION_ENDED" };
    let duplicate = Boolean(message);
    if (!message) {
        message = new Message({ ...key, content, readBy: [senderId], sendPending: true });
        try {
            await message.save();
        } catch (error) {
            if (error.code !== 11000 || !clientTempId) throw error;
            message = await findExisting();
            if (!message) throw error;
            duplicate = true;
        }
    }

    const advanced = await advanceConversation(conversationId, message);
    // Any retry can finish a new-format message, but only one attempt claims dispatch.
    // Legacy records can dispatch on repair only, so ordinary legacy retries stay silent.
    const shouldDispatch = message.sendPending === undefined
        ? advanced
        : message.sendPending && (await Message.updateOne(
            { _id: message._id, sendPending: true },
            { $set: { sendPending: false } },
            { timestamps: false }
        )).modifiedCount === 1;
    const dto = duplicate ? toMessageDto(message) : toMessageDto({
        ...message.toObject(),
        sender: { _id: senderId, name: sender.name, photos: sender.photos },
    });

    // A repair must not replay old content into a chat already cleared by a participant.
    const clearedBeforeRetry = duplicate && conversation.clearedAt?.some(({ at }) => at >= message.createdAt);
    return {
        message: dto,
        duplicate,
        shouldDispatch: shouldDispatch && !dto.isDeletedForEveryone && !clearedBeforeRetry,
        recipientId,
        participants,
    };
}

export function broadcastChatMessage(io, conversationId, participants, message) {
    if (!io) return;
    let broadcast = io.to(`conversation:${conversationId}`);
    for (const participant of participants) broadcast = broadcast.to(`user:${participant}`);
    broadcast.emit("chat:new-message", message);
}
